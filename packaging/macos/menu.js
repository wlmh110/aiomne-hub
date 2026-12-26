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
var updatesItem, updatesMenu, updatesLine, autoItem, checkItem;
var pairingItem, pairingOpen = false, qrVisible = false;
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
    updates: '软件更新', autoUpdate: '自动更新', checkUpdate: '检查更新',
    updateFailed: '未能确认更新操作。请刷新本机概览后重试。',
    updateStates: {
      idle: '尚未检查更新', checking: '正在检查更新…', current: '已是最新版本',
      downloading: '正在下载更新…', ready: '更新已就绪，下次启动时生效',
      failed: '更新失败，请重试', unsupported: '当前安装不支持自动更新',
      missing: '请更新本机后台程序以使用软件更新'
    },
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
    copy: '复制当前连接码', privateCode: '含长期凭据，仅供可信桌面客户端配置服务器',
    pairing: '设备配对', pairNext: '继续', pairNew: '配对新浏览器', pairName: '设备名称（选填）',
    pairNotice: '邀请仅限 10 分钟内使用一次，配对后长期有效。权限取设备授权和电脑本机设置中的较低者。只读也能查看会话和文件。给他人看单条会话，请在 WebUI 中分享。',
    pairPending: '待配对，有效至', pairOnline: '在线', pairOffline: '离线',
    pairCreate: '生成配对邀请', pairWeb: 'WebUI 地址（默认与服务器同域）',
    pairTrust: '仅在确认信任此网站时继续。网页可使用授予此浏览器的权限。',
    pairScan: '请仅用自己的可信设备扫码或打开链接。邀请有效至',
    pairCopy: '复制配对链接', pairCopied: '已复制配对链接。', pairHide: '隐藏',
    pairRevoke: '撤销', pairConfirm: '撤销设备后，该浏览器将断开连接，它创建的会话分享也会失效。撤销待用邀请后，链接立即失效。',
    pairRevoked: '已撤销授权。', pairSaved: '设备权限已更新。', pairEncryption: '请先开启端到端加密再配对。',
    pairEnable: '开启加密', pairSetup: '在本机生成端到端加密密钥并重连？若其他电脑已有密钥，请取消并使用那台电脑的桌面连接码。',
    pairEnabled: '已开启端到端加密。重新连接后，请再次打开设备配对。',
    pairFailed: '未能确认操作结果，请检查服务器和 WebUI 地址后重试。', pairUpgrade: '请更新本机后台程序和服务器后重试。',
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
    updates: '軟體更新', autoUpdate: '自動更新', checkUpdate: '檢查更新',
    updateFailed: '無法確認更新操作。請重新整理本機概覽後再試。',
    updateStates: {
      idle: '尚未檢查更新', checking: '正在檢查更新…', current: '已是最新版本',
      downloading: '正在下載更新…', ready: '更新已就緒，下次啟動時生效',
      failed: '更新失敗，請重試', unsupported: '目前安裝不支援自動更新',
      missing: '請更新本機背景程式以使用軟體更新'
    },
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
    copy: '複製目前的連線碼', privateCode: '含長期憑證，僅供信任的桌面用戶端設定伺服器',
    pairing: '裝置配對', pairNext: '繼續', pairNew: '配對新瀏覽器', pairName: '裝置名稱（選填）',
    pairNotice: '邀請僅限 10 分鐘內使用一次，配對後長期有效。權限以裝置授權和電腦本機設定中較低的權限為準。唯讀也能查看對話和檔案。若要分享單一對話，請在 WebUI 操作。',
    pairPending: '待配對，有效至', pairOnline: '在線', pairOffline: '離線',
    pairCreate: '產生配對邀請', pairWeb: 'WebUI 網址（預設與伺服器同網域）',
    pairTrust: '請確認網站可信再繼續。網站可使用授予此瀏覽器的權限。',
    pairScan: '請只用自己的信任裝置掃碼或開啟連結。邀請有效至',
    pairCopy: '複製配對連結', pairCopied: '已複製配對連結。', pairHide: '隱藏',
    pairRevoke: '撤銷', pairConfirm: '撤銷裝置後，該瀏覽器會中斷連線，透過它建立的對話分享也會失效。撤銷待用邀請後，連結立即失效。',
    pairRevoked: '已撤銷授權。', pairSaved: '已更新裝置權限。', pairEncryption: '請先開啟端對端加密再配對。',
    pairEnable: '開啟加密', pairSetup: '在本機產生端對端加密金鑰並重新連線？若其他電腦已有金鑰，請取消並使用該電腦的桌面連線碼。',
    pairEnabled: '已開啟端對端加密。重新連線後，請再次開啟裝置配對。',
    pairFailed: '無法確認操作結果，請檢查伺服器和 WebUI 網址後再試。', pairUpgrade: '請先更新本機背景程式及伺服器。',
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
    updates: 'Software updates', autoUpdate: 'Automatic updates', checkUpdate: 'Check for updates',
    updateFailed: 'Could not confirm the update request. Refresh the device overview and try again.',
    updateStates: {
      idle: 'No update check yet', checking: 'Checking for updates…', current: 'Up to date',
      downloading: 'Downloading update…', ready: 'Update ready for the next launch',
      failed: 'Update failed. Try again.', unsupported: 'Automatic updates unavailable for this installation',
      missing: 'Update the local agent to manage software updates'
    },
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
    copy: 'Copy current connection code', privateCode: 'Long-term credentials for trusted desktop clients only',
    pairing: 'Device pairing', pairNext: 'Continue', pairNew: 'Pair a new browser', pairName: 'Device name (optional)',
    pairNotice: 'Use the invitation once within 10 minutes. Your browser stays paired. Each computer enforces the lower of its local and device permissions. Even read-only access includes conversations and files. Use WebUI to share just one chat.',
    pairPending: 'Pending until', pairOnline: 'Online', pairOffline: 'Offline',
    pairCreate: 'Create invitation', pairWeb: 'WebUI address (defaults to your server)',
    pairTrust: 'Only continue if you trust this site. It can use the permissions granted to this browser.',
    pairScan: 'Scan or open the link only on your own trusted device. Invitation expires',
    pairCopy: 'Copy pairing link', pairCopied: 'Pairing link copied.', pairHide: 'Hide',
    pairRevoke: 'Revoke', pairConfirm: 'Revoking a device also ends its conversation shares. Revoking a pending invitation invalidates its link immediately.',
    pairRevoked: 'Access revoked.', pairSaved: 'Device permissions updated.', pairEncryption: 'Enable end-to-end encryption before pairing.',
    pairEnable: 'Enable encryption', pairSetup: 'Generate a room key on this Mac and reconnect? If another computer has a key, cancel and use its desktop connection code.',
    pairEnabled: 'Encryption enabled. Open device pairing again after reconnecting.',
    pairFailed: 'Unable to confirm. Check the server and WebUI address and try again.', pairUpgrade: 'Update the local agent and server and try again.',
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
  pairingItem.title = strings.pairing;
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

function localRequest(operation, value) {
  if (['status', 'connection-code', 'mode', 'updates', 'devices'].indexOf(operation) < 0) return null;
  var body = {};
  if (operation === 'mode') {
    if (modes.indexOf(value) < 0) return null;
    body.mode = value;
  } else if (operation === 'updates') {
    if (value === 'check') body.check = true;
    else if (typeof value === 'boolean') body.enabled = value;
    else return null;
  } else if (operation === 'devices') {
    if (!value || ['list', 'create', 'update', 'revoke', 'enableEncryption'].indexOf(value.action) < 0) return null;
    body = value;
  }
  // Keep the local token out of argv. Ignore curl config and proxies, never
  // follow redirects, and keep the response exclusively in a private pipe.
  var file = home + '/.aiomne/local-token.json';
  var text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  var config = JSON.parse(ObjC.unwrap(text));
  if (typeof config.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(config.token) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return null;
  var args = ['-q', '--silent', '--noproxy', '*', '--max-redirs', '0', '--max-time', operation === 'devices' ? '12' : '2',
    '--header', '@-', '--write-out', '\n%{http_code}'];
  if (operation !== 'status') {
    args.push('--header', 'Content-Type: application/json', '--data', JSON.stringify(body));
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
  if ((operation === 'connection-code' || operation === 'devices') && (status === '404' || status === '405' || status === '501')) return { unsupported: true };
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

// The standalone helper ships as a single JXA file. Keep the invitation and
// its PNG in memory, never in a menu title, process argument, log or file.
function pairingDialog(title, detail, buttons, view) {
  var alert = $.NSAlert.alloc.init;
  alert.messageText = title;
  alert.informativeText = detail;
  if (view) alert.accessoryView = view;
  buttons.forEach(function (button) { alert.addButtonWithTitle(button); });
  nativeApp.activateIgnoringOtherApps(true);
  return Number(alert.runModal) - 1000;
}

function pairingMessage(message) {
  pairingDialog(strings.pairing, message, [strings.ok]);
}

function pairingPopup(labels, index) {
  var popup = $.NSPopUpButton.alloc.initWithFramePullsDown($.NSMakeRect(0, 0, 380, 30), false);
  labels.forEach(function (label) { popup.addItemWithTitle(label); });
  popup.selectItemAtIndex(index);
  return popup;
}

function deviceLabel(device) {
  var label = String(device.name || 'WebUI').replace(/[\r\n\t]/g, ' ').slice(0, 80);
  return label + ' · ' + device.id.slice(0, 6);
}

function pairingRequest(before, request) {
  // A server change in a second desktop window invalidates a pending prompt.
  var latest = localRequest('status');
  if (!latest || !latest.connected || !latest.caps || (latest.caps.e2e === 1) === (request.action === 'enableEncryption') ||
      ['id', 'pid', 'hub', 'room'].some(function (k) { return before[k] !== latest[k]; })) throw Error();
  var result = localRequest('devices', request);
  if (result && result.unsupported) throw Error('upgrade');
  if (!result || !Array.isArray(result.devices) || !result.devices.every(function (d) {
    return d && /^[\w-]{22}$/.test(d.id) && modes.indexOf(d.mode) >= 0;
  })) throw Error();
  return result;
}

function showPairingCode(reply) {
  var parts = typeof reply.url === 'string' && /^(https?:\/\/[^#?\s@]+)#connect\/([\w-]{22})\.[\w-]{43}(?:\/[\w%!.~*'()-]+)?$/.exec(reply.url);
  if (!parts || !reply.devices.some(function (d) { return d.id === parts[2] && !d.pairedAt; }) ||
      !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= Date.now() ||
      !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(reply.qr)) throw Error();
  var data = $.NSData.alloc.initWithBase64EncodedStringOptions(reply.qr.split(',')[1], 0);
  var image = $.NSImage.alloc.initWithData(data);
  if (!image || !image.isValid) throw Error();
  var qr = $.NSImageView.alloc.initWithFrame($.NSMakeRect(0, 0, 280, 280));
  qr.image = image;
  qr.imageScaling = 0; // NSImageScaleProportionallyDown
  var ttl = Math.min(600, (reply.expiresAt - Date.now()) / 1000);
  if (ttl <= 0) return;
  // NSAlert runs a nested modal run loop. A default-mode timer won't fire.
  var end = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(ttl, actions, 'expirePairing:', null, false);
  $.NSRunLoop.currentRunLoop.addTimerForMode(end, $.NSModalPanelRunLoopMode);
  qrVisible = true;
  var pressed;
  try {
    var detail = parts[1] + '\n' + strings.pairScan + ' ' + new Date(reply.expiresAt).toLocaleString();
    pressed = pairingDialog(strings.pairing, detail, [strings.pairHide, strings.pairCopy], qr);
  } finally {
    qrVisible = false;
    end.invalidate;
    qr.image = null;
  }
  if (pressed !== 1 || Date.now() >= reply.expiresAt) return;
  var board = $.NSPasteboard.generalPasteboard;
  board.clearContents;
  if (!board.setStringForType(reply.url, $.NSPasteboardTypeString)) throw Error();
  pairingMessage(strings.pairCopied);
}

function editPairing(before, device) {
  var popup = pairingPopup(modes.map(function (mode) { return strings.modes[mode]; }), device ? modes.indexOf(device.mode) : 0);
  var title = device ? deviceLabel(device) : strings.pairNew;
  var view = popup;
  var nameField, webField;
  var defaults = webURL(before.hub);
  var buttons = [strings.cancel, strings.applyMode, strings.pairRevoke];
  if (!device) {
    view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 380, 152));
    nameField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 120, 380, 26));
    nameField.placeholderString = strings.pairName;
    var label = $.NSTextField.labelWithString(strings.pairWeb);
    label.frame = $.NSMakeRect(0, 86, 380, 22);
    webField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 55, 380, 26));
    webField.placeholderString = defaults;
    [nameField, label, webField, popup].forEach(function (field) { view.addSubview(field); });
    buttons = [strings.cancel, strings.pairCreate];
  }
  var choice = pairingDialog(title, defaults + ' · ' + String(before.room || '') + '\n' + strings.pairNotice, buttons, view);
  if (choice === 2 && device) {
    if (pairingDialog(title, strings.pairConfirm, [strings.cancel, strings.pairRevoke]) !== 1) return;
    pairingRequest(before, { action: 'revoke', id: device.id });
    return pairingMessage(strings.pairRevoked);
  }
  if (choice !== 1) return;
  var mode = modes[Number(popup.indexOfSelectedItem)];
  if (!mode || (device && mode === device.mode)) return;
  if (mode !== 'plan' && pairingDialog(strings.modes[mode], strings.access[mode] + '\n\n' + strings.pairNotice,
      [strings.cancel, strings.pairNext]) !== 1) return;
  if (device) {
    pairingRequest(before, { action: 'update', id: device.id, mode: mode });
    return pairingMessage(strings.pairSaved);
  }
  var labelText = ObjC.unwrap(nameField.stringValue).trim();
  var address = ObjC.unwrap(webField.stringValue).trim();
  if (labelText.length > 80 || address.length > 1024 || (address &&
      (!/^https?:\/\//i.test(address) || /[?#@\s\\]/.test(address)))) throw Error();
  if (address && address !== defaults && pairingDialog(address, strings.pairTrust, [strings.cancel, strings.pairNext]) !== 1) return;
  showPairingCode(pairingRequest(before, { action: 'create', name: labelText, mode: mode, webUrl: address }));
}

function showPairing() {
  if (pairingOpen || !current || !current.connected) return;
  if (!current.caps) return pairingMessage(strings.pairEncryption);
  var before = current;
  pairingOpen = true;
  try {
    if (before.caps.e2e !== 1) {
      if (pairingDialog(strings.pairing, serverLabel() + '\n' + strings.pairSetup, [strings.cancel, strings.pairEnable]) !== 1) return;
      pairingRequest(before, { action: 'enableEncryption', hub: before.hub, room: before.room });
      return pairingMessage(strings.pairEnabled);
    }
    var devices = pairingRequest(before, { action: 'list' }).devices;
    if (!devices.length) return editPairing(before);
    var options = devices.map(function (device) {
      var state = device.pairedAt ? (device.online ? strings.pairOnline : strings.pairOffline)
        : strings.pairPending + ' ' + new Date(device.expiresAt).toLocaleString();
      return deviceLabel(device) + ' · ' + strings.modes[device.mode] + ' · ' + state;
    });
    var select = pairingPopup([strings.pairNew].concat(options), 0);
    if (pairingDialog(strings.pairing, serverLabel() + ' · ' + String(before.room || '') + '\n\n' + strings.pairNotice,
        [strings.cancel, strings.pairNext], select) !== 1) return;
    var index = Number(select.indexOfSelectedItem);
    if (index === 0 || devices[index - 1]) editPairing(before, devices[index - 1]);
  } catch (error) {
    pairingMessage(error.message === 'upgrade' ? strings.pairUpgrade : strings.pairFailed);
  } finally {
    pairingOpen = false;
    refresh();
  }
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

function updateInfo(status) {
  var info = status && status.updates;
  if (!info || typeof info.enabled !== 'boolean' ||
      ['idle', 'checking', 'current', 'downloading', 'ready', 'failed', 'unsupported'].indexOf(info.state) < 0) return null;
  return info;
}

function canCheck(info) {
  return !!info && ['checking', 'downloading', 'unsupported'].indexOf(info.state) < 0;
}

function requestUpdate(check) {
  var info = updateInfo(current);
  if (!info || info.state === 'unsupported' || (check && !canCheck(info))) return;
  var value = check ? 'check' : !info.enabled;
  var confirmed;
  try {
    confirmed = updateInfo(localRequest('updates', value));
  } catch (_) { /* Reload the actual settings on failure. */ }
  // NSButton toggles itself before firing. Always restore the Agent's reported state.
  refresh();
  var latest = updateInfo(current);
  if (!confirmed || confirmed.state === 'unsupported' ||
      (!check && (confirmed.enabled !== value || !latest || latest.enabled !== value))) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = strings.updates;
    alert.informativeText = strings.updateFailed;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
  }
}

function renderUpdates() {
  var info = updateInfo(current);
  var supported = !!info && info.state !== 'unsupported';
  var summary = !current ? strings.offline : strings.updateStates[info ? info.state : 'missing'];
  if (info && typeof info.version === 'string' && /^[a-zA-Z0-9._+-]{1,48}$/.test(info.version)) {
    summary += ' · ' + info.version;
  }
  var details = summary;
  if (info && typeof info.checkedAt === 'number' && info.checkedAt > 0 && info.checkedAt < 8640000000000000) {
    details += '\n' + strings.checked + ' ' + new Date(info.checkedAt).toLocaleString(locale);
  }
  function controls(toggle, check) {
    toggle.title = strings.autoUpdate;
    toggle.enabled = supported;
    toggle.state = supported && info.enabled ? 1 : 0;
    check.title = strings.checkUpdate;
    check.enabled = canCheck(info);
  }
  if (overview) {
    controls(overview.autoUpdate, overview.checkUpdate);
    overview.updates.stringValue = summary;
    overview.updates.toolTip = details;
  }
  if (!overviewOnly) {
    updatesItem.title = updatesMenu.title = strings.updates;
    updatesLine.title = summary;
    updatesLine.toolTip = details;
    controls(autoItem, checkItem);
  }
}

// The menu helper is also distributed as a single script. Use AppKit directly
// and reuse the existing /status snapshot, never /config or the connection code.
function createOverview() {
  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
    $.NSMakeRect(0, 0, 544, 510), 7, 2, false); // titled, closable, miniaturizable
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
    changeMode: button(342, 195, 180, 'showModes:'),
    autoUpdate: $.NSButton.checkboxWithTitleTargetAction('', actions, 'toggleUpdates:'),
    checkUpdate: button(338, 95, 184, 'checkUpdates:'),
    updates: label(26, 69, 492, 22, 13, false),
    dot: label(26, 460, 24, 27, 17, true),
    status: label(52, 456, 346, 33, 22, true),
    time: label(53, 434, 450, 20, 12, false),
    reload: button(416, 450, 106, 'update:'),
    pairing: button(22, 16, 164, 'showPairing:'),
    connect: button(192, 16, 180, 'connectToServer:'),
    open: button(378, 16, 144, 'openConsole:')
  };
  panel.autoUpdate.frame = $.NSMakeRect(26, 97, 290, 28);
  view.addSubview(panel.autoUpdate);
  view.menu = panel.modes.menu;
  panel.dot.stringValue = '●';
  separator(419);
  ['device', 'hub', 'room', 'encryption', 'version', 'permissions'].forEach(function (key, i) {
    var y = key === 'permissions' ? 199 : 383 - i * 33;
    panel.rows[key] = {
      title: label(26, y, 160, 22, 13, false),
      value: label(190, y, key === 'permissions' ? 150 : 328, 22, 14, true)
    };
  });
  separator(233);
  panel.detail = label(26, 147, 492, 44, 13, false);
  panel.detail.lineBreakMode = 0; // word wrapping
  panel.detail.maximumNumberOfLines = 2;
  panel.detail.usesSingleLineMode = false;
  separator(141);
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
  ui.pairing.title = strings.pairing;
  ui.pairing.enabled = !!current && current.connected === true && !pairingOpen;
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
  renderUpdates();
  if (overview) renderOverview(status, canConnect);
  if (overviewOnly) return;
  permissionsItem.title = strings.permissions;
  permissionsItem.enabled = canChangeMode();
  renderModes(trayModes);
  openItem.enabled = Boolean(webAddress);
  pairingItem.enabled = !!current && current.connected === true && !pairingOpen;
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

// This self-contained verifier runs in Node because JXA has no Ed25519 API.
// Its only argument is the fixed active cache path. No staged or remote data
// participates in the command line, key selection or program construction.
function verifyMenuBundle() {
  var fs = require('node:fs');
  var crypto = require('node:crypto');
  var publicKey = crypto.createPublicKey({
    key: Buffer.from('MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=', 'base64'),
    format: 'der', type: 'spki'
  });
  var maxFile = 16 * 1024 * 1024, maxMenu = 512 * 1024;
  function verified(envelope, limit) {
    if (!envelope || typeof envelope.payload !== 'string' || Buffer.byteLength(envelope.payload) > limit ||
        typeof envelope.signature !== 'string' || envelope.signature.length !== 88) throw Error();
    var signature = Buffer.from(envelope.signature, 'base64');
    var bytes = Buffer.from(envelope.payload, 'utf8');
    if (signature.length !== 64 || signature.toString('base64') !== envelope.signature ||
        bytes.toString('utf8') !== envelope.payload || !crypto.verify(null, bytes, publicKey, signature)) throw Error();
    return JSON.parse(envelope.payload);
  }
  function versionParts(version) {
    if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw Error();
    var parts = version.split('.').map(Number);
    if (!parts.every(Number.isSafeInteger)) throw Error();
    return parts;
  }
  // A single descriptor pins this snapshot across an atomic replacement.
  var fd = fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  var data;
  try {
    var stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > maxFile) return;
    data = Buffer.alloc(stat.size);
    for (var at = 0; at < data.length;) {
      var n = fs.readSync(fd, data, at, data.length - at, null);
      if (!n) return;
      at += n;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null)) return;
  } finally {
    fs.closeSync(fd);
  }
  var release = verified(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)), maxFile);
  if (!release || release.format !== 1) return;
  var bundle = verified(release.menu, maxMenu);
  if (!bundle || bundle.type !== 'aiomne-menu-v1' || bundle.version !== release.version ||
      typeof bundle.script !== 'string' || !bundle.script || bundle.script.indexOf('\0') >= 0 ||
      Buffer.from(bundle.script, 'utf8').toString('utf8') !== bundle.script) return;
  var next = versionParts(bundle.version), embedded = versionParts('0.1.0');
  for (var i = 0; i < next.length; i++) {
    if (next[i] > embedded[i]) return process.stdout.write(bundle.script, 'utf8');
    if (next[i] < embedded[i]) return;
  }
}

function loadActiveMenu(node) {
  var file = home + '/.aiomne/updates/active.json';
  var files = $.NSFileManager.defaultManager;
  if (typeof node !== 'string' || node.charAt(0) !== '/' || !files.fileExistsAtPath(file) ||
      !files.isExecutableFileAtPath(node)) return null;
  var task = quietTask(node, ['-e', '(' + verifyMenuBundle.toString() + ')()', file]);
  // Do not inherit Node preload hooks or search paths from the launcher.
  task.environment = $.NSDictionary.dictionary;
  task.currentDirectoryPath = '/';
  var output = $.NSPipe.pipe;
  task.standardOutput = output;
  task.launch;
  var data = output.fileHandleForReading.readDataToEndOfFile;
  task.waitUntilExit;
  if (Number(task.terminationStatus) !== 0 || !data || !data.length || data.length > 512 * 1024) return null;
  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
}

function run(argv) {
  var node = argv[0] === '--agent' ? argv[2] :
    argv[0] === '--installed' || argv[0] === '--overview' ? argv[1] : null;
  try {
    var script = loadActiveMenu(node);
    if (typeof script === 'string' && script) {
      // Never reopen a filename after verification. Enter the signed menu
      // directly, skipping its own update loader and keeping its globals local.
      return new Function('argv', 'var runBundledMenu;\n' + script + '\nreturn runBundledMenu(argv);')(argv);
    }
  } catch (_) { /* An absent, damaged or incompatible cache leaves the built-in menu available. */ }
  return runBundledMenu(argv);
}

function runBundledMenu(argv) {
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
      'showPairing:': { types: ['void', ['id']], implementation: showPairing },
      'expirePairing:': { types: ['void', ['id']], implementation: function () {
        if (qrVisible) nativeApp.abortModal;
      } },
      'showModes:': { types: ['void', ['id']], implementation: showModes },
      'chooseMode:': { types: ['void', ['id']], implementation: chooseMode },
      'toggleUpdates:': { types: ['void', ['id']], implementation: function () { requestUpdate(false); } },
      'checkUpdates:': { types: ['void', ['id']], implementation: function () { requestUpdate(true); } },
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
  pairingItem = item('', 'showPairing:');
  permissionsItem = item('');
  trayModes = createModeMenu(false);
  permissionsItem.submenu = trayModes.menu;
  updatesItem = item('');
  updatesItem.enabled = true;
  updatesMenu = $.NSMenu.alloc.initWithTitle('');
  updatesMenu.autoenablesItems = false;
  updatesItem.submenu = updatesMenu;
  updatesLine = item('', null, updatesMenu);
  autoItem = item('', 'toggleUpdates:', updatesMenu);
  checkItem = item('', 'checkUpdates:', updatesMenu);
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
